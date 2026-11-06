import { AppError } from '../../../shared/index.js';
import { isUuid } from './identifiers.js';

export const AD_ACCOUNT_PROVIDERS = ['facebook'] as const;

export type AdAccountProvider = (typeof AD_ACCOUNT_PROVIDERS)[number];

export const AD_ACCOUNT_STATUSES = ['active', 'revoked', 'expired'] as const;

export type AdAccountStatus = (typeof AD_ACCOUNT_STATUSES)[number];

const EXTERNAL_ACCOUNT_PATTERN = /^act_[0-9]{5,32}$/;
const PAGE_ID_PATTERN = /^[0-9]{5,32}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const TIMEZONE_PATTERN = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;
const ACCOUNT_NAME_MAX_LENGTH = 200;
const CREDENTIAL_MAX_LENGTH = 4_096;
const TIMEZONE_MAX_LENGTH = 64;

export interface AdAccountConnectionSnapshot {
  readonly id: string;
  readonly tenantId: string;
  readonly provider: AdAccountProvider;
  readonly externalAccountId: string;
  readonly accountName: string;
  readonly pageId: string | null;
  readonly currency: string;
  readonly timezone: string;
  /**
   * Opaque, already-encrypted credential. The domain never interprets it and
   * the HTTP layer never returns it.
   */
  readonly credential: string;
  readonly tokenExpiresAt: Date | null;
  readonly status: AdAccountStatus;
  readonly lastSyncedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ConnectAdAccountInput {
  readonly id: string;
  readonly tenantId: string;
  readonly provider: AdAccountProvider;
  readonly externalAccountId: string;
  readonly accountName: string;
  readonly pageId?: string | null;
  readonly currency: string;
  readonly timezone: string;
  readonly credential: string;
  readonly tokenExpiresAt?: Date | null;
  readonly now?: Date;
}

export interface RefreshAdAccountCredentialInput {
  readonly accountName: string;
  readonly pageId?: string | null;
  readonly currency: string;
  readonly timezone: string;
  readonly credential: string;
  readonly tokenExpiresAt?: Date | null;
  readonly now?: Date;
}

export function isAdAccountProvider(value: unknown): value is AdAccountProvider {
  return typeof value === 'string' && (AD_ACCOUNT_PROVIDERS as readonly string[]).includes(value);
}

export function isAdAccountStatus(value: unknown): value is AdAccountStatus {
  return typeof value === 'string' && (AD_ACCOUNT_STATUSES as readonly string[]).includes(value);
}

function isValidDate(value: Date): boolean {
  return !Number.isNaN(value.getTime());
}

function copyDate(value: Date): Date {
  return new Date(value.getTime());
}

function invalidConnection(code: string, message: string, field: string): AppError {
  return new AppError(message, {
    statusCode: 400,
    code,
    details: { field },
  });
}

function connectionDataCorruption(field: string): AppError {
  return new AppError(`Stored ad account has an invalid ${field}`, {
    statusCode: 500,
    code: 'AD_ACCOUNT_DATA_CORRUPT',
    details: { field },
  });
}

function normalizeAccountName(value: string): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0 || normalized.length > ACCOUNT_NAME_MAX_LENGTH) {
    throw invalidConnection(
      'INVALID_AD_ACCOUNT',
      `Ad account name must be between 1 and ${ACCOUNT_NAME_MAX_LENGTH} characters`,
      'accountName',
    );
  }
  return normalized;
}

function normalizeCurrency(value: string): string {
  const currency = value.trim().toUpperCase();
  if (!CURRENCY_PATTERN.test(currency)) {
    throw invalidConnection(
      'INVALID_AD_ACCOUNT',
      'Ad account currency must be a three-letter ISO code',
      'currency',
    );
  }
  return currency;
}

function normalizeTimezone(value: string): string {
  const timezone = value.trim();
  if (timezone.length === 0 || timezone.length > TIMEZONE_MAX_LENGTH) {
    throw invalidConnection(
      'INVALID_AD_ACCOUNT',
      'Ad account timezone must be between 1 and 64 characters',
      'timezone',
    );
  }
  if (!TIMEZONE_PATTERN.test(timezone)) {
    throw invalidConnection(
      'INVALID_AD_ACCOUNT',
      'Ad account timezone must look like Europe/London',
      'timezone',
    );
  }
  return timezone;
}

function normalizePageId(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  const pageId = value.trim();
  if (pageId.length === 0) {
    return null;
  }
  if (!PAGE_ID_PATTERN.test(pageId)) {
    throw invalidConnection(
      'INVALID_AD_ACCOUNT',
      'Facebook page id must be a numeric id',
      'pageId',
    );
  }
  return pageId;
}

function normalizeCredential(value: string): string {
  const credential = value.trim();
  if (credential.length === 0 || credential.length > CREDENTIAL_MAX_LENGTH) {
    throw invalidConnection(
      'INVALID_AD_ACCOUNT',
      'Ad account credential must be a non-empty opaque string',
      'credential',
    );
  }
  return credential;
}

function normalizeExpiry(value: Date | null | undefined): Date | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (!isValidDate(value)) {
    throw invalidConnection(
      'INVALID_AD_ACCOUNT',
      'Ad account token expiry is invalid',
      'tokenExpiresAt',
    );
  }
  return copyDate(value);
}

/**
 * Connected advertising account, including the encrypted credential needed to
 * call the provider. Credentials are rotated through `refreshCredential`; a
 * revoked or expired connection is never silently treated as usable.
 */
export class AdAccountConnection {
  private constructor(private readonly snapshot: AdAccountConnectionSnapshot) {}

  static connect(input: ConnectAdAccountInput): AdAccountConnection {
    if (!isUuid(input.id)) {
      throw invalidConnection('INVALID_AD_ACCOUNT', 'Ad account id must be a UUID', 'id');
    }
    if (!isUuid(input.tenantId)) {
      throw invalidConnection('INVALID_TENANT_ID', 'Tenant id must be a UUID', 'tenantId');
    }
    if (!isAdAccountProvider(input.provider)) {
      throw invalidConnection(
        'INVALID_AD_ACCOUNT',
        'Ad account provider is not supported',
        'provider',
      );
    }

    const externalAccountId = input.externalAccountId.trim();
    if (!EXTERNAL_ACCOUNT_PATTERN.test(externalAccountId)) {
      throw invalidConnection(
        'INVALID_AD_ACCOUNT',
        'Ad account id must look like act_1234567890',
        'externalAccountId',
      );
    }

    const now = input.now ?? new Date();
    if (!isValidDate(now)) {
      throw connectionDataCorruption('timestamp');
    }

    return new AdAccountConnection({
      id: input.id,
      tenantId: input.tenantId,
      provider: input.provider,
      externalAccountId,
      accountName: normalizeAccountName(input.accountName),
      pageId: normalizePageId(input.pageId),
      currency: normalizeCurrency(input.currency),
      timezone: normalizeTimezone(input.timezone),
      credential: normalizeCredential(input.credential),
      tokenExpiresAt: normalizeExpiry(input.tokenExpiresAt),
      status: 'active',
      lastSyncedAt: null,
      createdAt: copyDate(now),
      updatedAt: copyDate(now),
    });
  }

  static reconstitute(snapshot: AdAccountConnectionSnapshot): AdAccountConnection {
    if (!isUuid(snapshot.id)) {
      throw connectionDataCorruption('id');
    }
    if (!isUuid(snapshot.tenantId)) {
      throw connectionDataCorruption('tenant_id');
    }
    if (!isAdAccountProvider(snapshot.provider)) {
      throw connectionDataCorruption('provider');
    }
    if (!EXTERNAL_ACCOUNT_PATTERN.test(snapshot.externalAccountId)) {
      throw connectionDataCorruption('external_account_id');
    }
    if (
      snapshot.accountName.trim().length === 0 ||
      snapshot.accountName.length > ACCOUNT_NAME_MAX_LENGTH
    ) {
      throw connectionDataCorruption('account_name');
    }
    if (snapshot.pageId !== null && !PAGE_ID_PATTERN.test(snapshot.pageId)) {
      throw connectionDataCorruption('page_id');
    }
    if (!CURRENCY_PATTERN.test(snapshot.currency)) {
      throw connectionDataCorruption('currency');
    }
    if (!TIMEZONE_PATTERN.test(snapshot.timezone)) {
      throw connectionDataCorruption('timezone');
    }
    if (snapshot.credential.length === 0 || snapshot.credential.length > CREDENTIAL_MAX_LENGTH) {
      throw connectionDataCorruption('credential');
    }
    if (!isAdAccountStatus(snapshot.status)) {
      throw connectionDataCorruption('status');
    }
    if (snapshot.tokenExpiresAt !== null && !isValidDate(snapshot.tokenExpiresAt)) {
      throw connectionDataCorruption('token_expires_at');
    }
    if (snapshot.lastSyncedAt !== null && !isValidDate(snapshot.lastSyncedAt)) {
      throw connectionDataCorruption('last_synced_at');
    }
    if (!isValidDate(snapshot.createdAt) || !isValidDate(snapshot.updatedAt)) {
      throw connectionDataCorruption('timestamp');
    }
    if (snapshot.updatedAt.getTime() < snapshot.createdAt.getTime()) {
      throw connectionDataCorruption('updated_at');
    }

    return new AdAccountConnection({
      ...snapshot,
      tokenExpiresAt: snapshot.tokenExpiresAt === null ? null : copyDate(snapshot.tokenExpiresAt),
      lastSyncedAt: snapshot.lastSyncedAt === null ? null : copyDate(snapshot.lastSyncedAt),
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

  get provider(): AdAccountProvider {
    return this.snapshot.provider;
  }

  get externalAccountId(): string {
    return this.snapshot.externalAccountId;
  }

  get accountName(): string {
    return this.snapshot.accountName;
  }

  get pageId(): string | null {
    return this.snapshot.pageId;
  }

  get currency(): string {
    return this.snapshot.currency;
  }

  get timezone(): string {
    return this.snapshot.timezone;
  }

  get credential(): string {
    return this.snapshot.credential;
  }

  /** Never returned by the HTTP layer; exposed for repository persistence only. */
  get tokenExpiresAt(): Date | null {
    return this.snapshot.tokenExpiresAt === null ? null : copyDate(this.snapshot.tokenExpiresAt);
  }

  get status(): AdAccountStatus {
    return this.snapshot.status;
  }

  get lastSyncedAt(): Date | null {
    return this.snapshot.lastSyncedAt === null ? null : copyDate(this.snapshot.lastSyncedAt);
  }

  get createdAt(): Date {
    return copyDate(this.snapshot.createdAt);
  }

  get updatedAt(): Date {
    return copyDate(this.snapshot.updatedAt);
  }

  /**
   * A connection is usable only while active and unexpired. Callers must check
   * this before decrypting the credential so an expired token never reaches the
   * provider.
   */
  isUsable(now: Date = new Date()): boolean {
    return this.snapshot.status === 'active' && !this.isExpired(now);
  }

  isExpired(now: Date = new Date()): boolean {
    return (
      this.snapshot.tokenExpiresAt !== null &&
      this.snapshot.tokenExpiresAt.getTime() <= now.getTime()
    );
  }

  markSynced(now: Date = new Date()): AdAccountConnection {
    this.assertActive('synced');
    if (!isValidDate(now)) {
      throw connectionDataCorruption('timestamp');
    }

    return new AdAccountConnection({
      ...this.snapshot,
      lastSyncedAt: copyDate(now),
      updatedAt: copyDate(now),
    });
  }

  /**
   * Re-runs the OAuth exchange for an existing account. Reactivating a revoked
   * or expired connection is intentional: the tenant proved ownership again.
   */
  refreshCredential(input: RefreshAdAccountCredentialInput): AdAccountConnection {
    const now = input.now ?? new Date();
    if (!isValidDate(now)) {
      throw connectionDataCorruption('timestamp');
    }

    return new AdAccountConnection({
      ...this.snapshot,
      accountName: normalizeAccountName(input.accountName),
      pageId: normalizePageId(input.pageId),
      currency: normalizeCurrency(input.currency),
      timezone: normalizeTimezone(input.timezone),
      credential: normalizeCredential(input.credential),
      tokenExpiresAt: normalizeExpiry(input.tokenExpiresAt),
      status: 'active',
      updatedAt: copyDate(now),
    });
  }

  revoke(now: Date = new Date()): AdAccountConnection {
    if (this.snapshot.status === 'revoked') {
      return this;
    }
    if (!isValidDate(now)) {
      throw connectionDataCorruption('timestamp');
    }

    return new AdAccountConnection({
      ...this.snapshot,
      status: 'revoked',
      updatedAt: copyDate(now),
    });
  }

  toSnapshot(): AdAccountConnectionSnapshot {
    return {
      ...this.snapshot,
      tokenExpiresAt:
        this.snapshot.tokenExpiresAt === null ? null : copyDate(this.snapshot.tokenExpiresAt),
      lastSyncedAt:
        this.snapshot.lastSyncedAt === null ? null : copyDate(this.snapshot.lastSyncedAt),
      createdAt: copyDate(this.snapshot.createdAt),
      updatedAt: copyDate(this.snapshot.updatedAt),
    };
  }

  private assertActive(action: string): void {
    if (this.snapshot.status !== 'active') {
      throw new AppError(`A ${this.snapshot.status} ad account cannot be ${action}`, {
        statusCode: 409,
        code: 'AD_ACCOUNT_NOT_ACTIVE',
        details: { status: this.snapshot.status },
      });
    }
  }
}
