import { AppError } from '../../../shared/index.js';
import { isUuid } from './identifiers.js';

export const CAMPAIGN_STATUSES = ['active', 'paused', 'archived', 'completed', 'unknown'] as const;

export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const MIN_DAILY_BUDGET_CENTS = 100;
export const MAX_DAILY_BUDGET_CENTS = 100_000_000;

const CAMPAIGN_NAME_MAX_LENGTH = 200;
const CAMPAIGN_OBJECTIVE_MAX_LENGTH = 100;
const EXTERNAL_CAMPAIGN_ID_MAX_LENGTH = 100;

export interface CampaignMetricsSnapshot {
  readonly id: string;
  readonly tenantId: string;
  readonly adAccountId: string;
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
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export function isCampaignStatus(value: unknown): value is CampaignStatus {
  return typeof value === 'string' && (CAMPAIGN_STATUSES as readonly string[]).includes(value);
}

function isValidDate(value: Date): boolean {
  return !Number.isNaN(value.getTime());
}

function copyDate(value: Date): Date {
  return new Date(value.getTime());
}

function isNonNegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function isBudgetCents(value: number): boolean {
  return (
    Number.isSafeInteger(value) &&
    value >= MIN_DAILY_BUDGET_CENTS &&
    value <= MAX_DAILY_BUDGET_CENTS
  );
}

function invalidCampaignBudget(): AppError {
  return new AppError(
    `Campaign daily budget must be between ${MIN_DAILY_BUDGET_CENTS} and ${MAX_DAILY_BUDGET_CENTS} cents`,
    {
      statusCode: 400,
      code: 'INVALID_CAMPAIGN_BUDGET',
      details: { field: 'dailyBudgetCents' },
    },
  );
}

function campaignDataCorruption(field: string): AppError {
  return new AppError(`Stored campaign metrics have an invalid ${field}`, {
    statusCode: 500,
    code: 'CAMPAIGN_DATA_CORRUPT',
    details: { field },
  });
}

/**
 * Read model for a Facebook campaign plus the authoritative budget this module
 * manages. Spend and engagement numbers are a cache refreshed by `syncCampaigns`;
 * Facebook remains the source of truth.
 */
export class CampaignMetrics {
  private constructor(private readonly snapshot: CampaignMetricsSnapshot) {}

  static reconstitute(snapshot: CampaignMetricsSnapshot): CampaignMetrics {
    if (!isUuid(snapshot.id)) {
      throw campaignDataCorruption('id');
    }
    if (!isUuid(snapshot.tenantId)) {
      throw campaignDataCorruption('tenant_id');
    }
    if (!isUuid(snapshot.adAccountId)) {
      throw campaignDataCorruption('ad_account_id');
    }
    if (
      snapshot.externalCampaignId.trim().length === 0 ||
      snapshot.externalCampaignId.length > EXTERNAL_CAMPAIGN_ID_MAX_LENGTH
    ) {
      throw campaignDataCorruption('external_campaign_id');
    }
    if (snapshot.name.trim().length === 0 || snapshot.name.length > CAMPAIGN_NAME_MAX_LENGTH) {
      throw campaignDataCorruption('name');
    }
    if (!isCampaignStatus(snapshot.status)) {
      throw campaignDataCorruption('status');
    }
    if (
      snapshot.objective !== null &&
      (snapshot.objective.length === 0 || snapshot.objective.length > CAMPAIGN_OBJECTIVE_MAX_LENGTH)
    ) {
      throw campaignDataCorruption('objective');
    }
    if (snapshot.dailyBudgetCents !== null && !isNonNegativeInteger(snapshot.dailyBudgetCents)) {
      throw campaignDataCorruption('daily_budget');
    }
    if (
      snapshot.lifetimeBudgetCents !== null &&
      !isNonNegativeInteger(snapshot.lifetimeBudgetCents)
    ) {
      throw campaignDataCorruption('lifetime_budget');
    }
    if (
      !isNonNegativeInteger(snapshot.spendCents) ||
      !isNonNegativeInteger(snapshot.impressions) ||
      !isNonNegativeInteger(snapshot.clicks) ||
      !isNonNegativeInteger(snapshot.leads)
    ) {
      throw campaignDataCorruption('metrics');
    }
    if (!isValidDate(snapshot.syncedAt)) {
      throw campaignDataCorruption('synced_at');
    }
    if (!isValidDate(snapshot.createdAt) || !isValidDate(snapshot.updatedAt)) {
      throw campaignDataCorruption('timestamp');
    }
    if (snapshot.updatedAt.getTime() < snapshot.createdAt.getTime()) {
      throw campaignDataCorruption('updated_at');
    }

    return new CampaignMetrics({
      ...snapshot,
      syncedAt: copyDate(snapshot.syncedAt),
      createdAt: copyDate(snapshot.createdAt),
      updatedAt: copyDate(snapshot.updatedAt),
    });
  }

  get id(): string {
    return this.snapshot.id;
  }

  get tenantId(): string {
    return this.snapshot.tenantId;
  }

  get adAccountId(): string {
    return this.snapshot.adAccountId;
  }

  get externalCampaignId(): string {
    return this.snapshot.externalCampaignId;
  }

  get name(): string {
    return this.snapshot.name;
  }

  get status(): CampaignStatus {
    return this.snapshot.status;
  }

  get objective(): string | null {
    return this.snapshot.objective;
  }

  get dailyBudgetCents(): number | null {
    return this.snapshot.dailyBudgetCents;
  }

  get lifetimeBudgetCents(): number | null {
    return this.snapshot.lifetimeBudgetCents;
  }

  get spendCents(): number {
    return this.snapshot.spendCents;
  }

  get impressions(): number {
    return this.snapshot.impressions;
  }

  get clicks(): number {
    return this.snapshot.clicks;
  }

  get leads(): number {
    return this.snapshot.leads;
  }

  get syncedAt(): Date {
    return copyDate(this.snapshot.syncedAt);
  }

  get createdAt(): Date {
    return copyDate(this.snapshot.createdAt);
  }

  get updatedAt(): Date {
    return copyDate(this.snapshot.updatedAt);
  }

  isActive(): boolean {
    return this.snapshot.status === 'active';
  }

  /**
   * Applies a new daily budget to the local projection. Validation happens
   * before the provider call so an out-of-range budget never reaches Facebook.
   */
  changeDailyBudget(dailyBudgetCents: number, now: Date = new Date()): CampaignMetrics {
    if (this.snapshot.status === 'archived') {
      throw new AppError('An archived campaign cannot be edited', {
        statusCode: 409,
        code: 'CAMPAIGN_ARCHIVED',
      });
    }
    if (!isBudgetCents(dailyBudgetCents)) {
      throw invalidCampaignBudget();
    }
    if (!isValidDate(now)) {
      throw campaignDataCorruption('timestamp');
    }

    return new CampaignMetrics({
      ...this.snapshot,
      dailyBudgetCents,
      updatedAt: copyDate(now),
    });
  }

  toSnapshot(): CampaignMetricsSnapshot {
    return {
      ...this.snapshot,
      syncedAt: copyDate(this.snapshot.syncedAt),
      createdAt: copyDate(this.snapshot.createdAt),
      updatedAt: copyDate(this.snapshot.updatedAt),
    };
  }
}
