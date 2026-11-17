import { AppError } from '../../../shared/index.js';
import { isUuid } from './identifiers.js';

export const MARKETING_CHANNELS = ['facebook', 'google', 'website', 'referral', 'other'] as const;

export type MarketingChannel = (typeof MARKETING_CHANNELS)[number];

export const MARKETING_CAMPAIGN_STATUSES = ['active', 'paused', 'archived'] as const;

export type MarketingCampaignStatus = (typeof MARKETING_CAMPAIGN_STATUSES)[number];

export const CAMPAIGN_PUBLIC_KEY_PATTERN = /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/;

const NAME_MAX_LENGTH = 160;
const EXTERNAL_ID_MAX_LENGTH = 100;
const UTM_MAX_LENGTH = 120;
const URL_MAX_LENGTH = 2_048;

export interface MarketingCampaignSnapshot {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly channel: MarketingChannel;
  readonly publicKey: string;
  readonly externalCampaignId: string | null;
  readonly utmSource: string | null;
  readonly utmMedium: string | null;
  readonly utmCampaign: string | null;
  readonly landingPage: string | null;
  readonly status: MarketingCampaignStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CreateMarketingCampaignInput {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly channel?: string;
  readonly publicKey: string;
  readonly externalCampaignId?: string | null;
  readonly utmSource?: string | null;
  readonly utmMedium?: string | null;
  readonly utmCampaign?: string | null;
  readonly landingPage?: string | null;
  readonly now?: Date;
}

export function isMarketingChannel(value: unknown): value is MarketingChannel {
  return typeof value === 'string' && (MARKETING_CHANNELS as readonly string[]).includes(value);
}

export function isMarketingCampaignStatus(value: unknown): value is MarketingCampaignStatus {
  return (
    typeof value === 'string' && (MARKETING_CAMPAIGN_STATUSES as readonly string[]).includes(value)
  );
}

function invalidField(field: string, message: string): AppError {
  return new AppError(message, {
    statusCode: 400,
    code: 'INVALID_CAMPAIGN',
    details: { field },
  });
}

function corruption(field: string): AppError {
  return new AppError(`Stored campaign has an invalid ${field}`, {
    statusCode: 500,
    code: 'CAMPAIGN_DATA_CORRUPT',
    details: { field },
  });
}

function isValidDate(value: Date): boolean {
  return !Number.isNaN(value.getTime());
}

function copyDate(value: Date): Date {
  return new Date(value.getTime());
}

function requiredText(value: string, field: string, maxLength: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0 || normalized.length > maxLength) {
    throw invalidField(field, `${field} must be between 1 and ${maxLength} characters`);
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
    throw invalidField(field, `${field} must be at most ${maxLength} characters`);
  }
  return normalized;
}

/**
 * Tenant-owned attribution campaign.
 *
 * This is the first-party counterpart to `discovery.campaign_metrics`: it is
 * created by the client, has a stable public key embedded in a landing page,
 * and is what a homeowner enquiry is attributed to. Facebook spend remains in
 * `campaign_metrics`; the two can be linked with `externalCampaignId`.
 */
export class MarketingCampaign {
  private constructor(private readonly snapshot: MarketingCampaignSnapshot) {}

  static create(input: CreateMarketingCampaignInput): MarketingCampaign {
    if (!isUuid(input.id)) {
      throw invalidField('id', 'Campaign id must be a UUID');
    }
    if (!isUuid(input.tenantId)) {
      throw invalidField('tenantId', 'Tenant id must be a UUID');
    }

    const channel = input.channel?.trim().toLowerCase() ?? 'website';
    if (!isMarketingChannel(channel)) {
      throw invalidField('channel', `channel must be one of: ${MARKETING_CHANNELS.join(', ')}`);
    }

    const publicKey = input.publicKey.trim().toLowerCase();
    if (!CAMPAIGN_PUBLIC_KEY_PATTERN.test(publicKey)) {
      throw invalidField(
        'publicKey',
        'publicKey must be 2-64 lowercase letters, digits, hyphens or underscores',
      );
    }

    const now = input.now ?? new Date();
    if (!isValidDate(now)) {
      throw corruption('timestamp');
    }

    return new MarketingCampaign({
      id: input.id,
      tenantId: input.tenantId,
      name: requiredText(input.name, 'name', NAME_MAX_LENGTH),
      channel,
      publicKey,
      externalCampaignId: optionalText(
        input.externalCampaignId,
        'externalCampaignId',
        EXTERNAL_ID_MAX_LENGTH,
      ),
      utmSource: optionalText(input.utmSource, 'utmSource', UTM_MAX_LENGTH),
      utmMedium: optionalText(input.utmMedium, 'utmMedium', UTM_MAX_LENGTH),
      utmCampaign: optionalText(input.utmCampaign, 'utmCampaign', UTM_MAX_LENGTH),
      landingPage: optionalText(input.landingPage, 'landingPage', URL_MAX_LENGTH),
      status: 'active',
      createdAt: copyDate(now),
      updatedAt: copyDate(now),
    });
  }

  static reconstitute(snapshot: MarketingCampaignSnapshot): MarketingCampaign {
    if (!isUuid(snapshot.id)) {
      throw corruption('id');
    }
    if (!isUuid(snapshot.tenantId)) {
      throw corruption('tenant_id');
    }
    if (!isMarketingChannel(snapshot.channel)) {
      throw corruption('channel');
    }
    if (!isMarketingCampaignStatus(snapshot.status)) {
      throw corruption('status');
    }
    if (!CAMPAIGN_PUBLIC_KEY_PATTERN.test(snapshot.publicKey)) {
      throw corruption('public_key');
    }
    if (snapshot.name.length === 0 || snapshot.name.length > NAME_MAX_LENGTH) {
      throw corruption('name');
    }
    if (!isValidDate(snapshot.createdAt) || !isValidDate(snapshot.updatedAt)) {
      throw corruption('timestamp');
    }

    return new MarketingCampaign({
      ...snapshot,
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

  get name(): string {
    return this.snapshot.name;
  }

  get channel(): MarketingChannel {
    return this.snapshot.channel;
  }

  get publicKey(): string {
    return this.snapshot.publicKey;
  }

  get externalCampaignId(): string | null {
    return this.snapshot.externalCampaignId;
  }

  get utmSource(): string | null {
    return this.snapshot.utmSource;
  }

  get utmMedium(): string | null {
    return this.snapshot.utmMedium;
  }

  get utmCampaign(): string | null {
    return this.snapshot.utmCampaign;
  }

  get landingPage(): string | null {
    return this.snapshot.landingPage;
  }

  get status(): MarketingCampaignStatus {
    return this.snapshot.status;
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

  archive(now: Date = new Date()): MarketingCampaign {
    if (this.snapshot.status === 'archived') {
      return this;
    }
    return new MarketingCampaign({
      ...this.snapshot,
      status: 'archived',
      updatedAt: copyDate(now),
    });
  }
}
