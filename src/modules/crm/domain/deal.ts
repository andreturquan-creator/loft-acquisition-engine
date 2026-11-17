import { AppError } from '../../../shared/index.js';
import { isUuid } from './identifiers.js';

export const DEAL_STATUSES = ['open', 'won', 'lost'] as const;

export type DealStatus = (typeof DEAL_STATUSES)[number];

const MAX_AMOUNT_CENTS = 100_000_000;

export interface DealSnapshot {
  readonly id: string;
  readonly tenantId: string;
  readonly leadId: string;
  readonly quotationId: string | null;
  readonly valueCents: number;
  readonly currency: string;
  readonly status: DealStatus;
  readonly expectedCloseDate: Date | null;
  readonly lossReason: string | null;
  readonly createdBy: string;
  readonly wonAt: Date | null;
  readonly lostAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CreateDealInput {
  readonly id: string;
  readonly tenantId: string;
  readonly leadId: string;
  readonly quotationId?: string | null;
  readonly valueCents: number;
  readonly currency?: string;
  readonly expectedCloseDate?: Date | null;
  readonly createdBy: string;
  readonly now?: Date;
}

export function isDealStatus(value: unknown): value is DealStatus {
  return typeof value === 'string' && (DEAL_STATUSES as readonly string[]).includes(value);
}

function invalid(field: string, message: string): AppError {
  return new AppError(message, {
    statusCode: 400,
    code: 'INVALID_DEAL',
    details: { field },
  });
}

function corrupt(field: string): AppError {
  return new AppError(`Stored deal has an invalid ${field}`, {
    statusCode: 500,
    code: 'CRM_DATA_CORRUPT',
    details: { field },
  });
}

function isValidDate(value: Date): boolean {
  return !Number.isNaN(value.getTime());
}

function copyDate(value: Date): Date {
  return new Date(value.getTime());
}

function closed(): AppError {
  return new AppError('A won or lost deal cannot be changed', {
    statusCode: 409,
    code: 'DEAL_CLOSED',
  });
}

/**
 * The commercial opportunity for one lead.
 *
 * Exactly one deal exists per lead (enforced by the schema), so revenue can be
 * attributed without double counting. A deal optionally references the
 * quotation that justified its value.
 */
export class Deal {
  private constructor(private readonly snapshot: DealSnapshot) {}

  static create(input: CreateDealInput): Deal {
    if (!isUuid(input.id) || !isUuid(input.tenantId) || !isUuid(input.leadId)) {
      throw invalid('id', 'Deal, tenant and lead ids must be UUIDs');
    }
    if (
      input.quotationId !== null &&
      input.quotationId !== undefined &&
      !isUuid(input.quotationId)
    ) {
      throw invalid('quotationId', 'quotationId must be a UUID');
    }
    if (
      !Number.isSafeInteger(input.valueCents) ||
      input.valueCents < 0 ||
      input.valueCents > MAX_AMOUNT_CENTS
    ) {
      throw invalid('valueCents', `valueCents must be between 0 and ${MAX_AMOUNT_CENTS}`);
    }
    if (
      input.expectedCloseDate !== null &&
      input.expectedCloseDate !== undefined &&
      !isValidDate(input.expectedCloseDate)
    ) {
      throw invalid('expectedCloseDate', 'expectedCloseDate must be a valid date');
    }

    const currency = (input.currency ?? 'GBP').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw invalid('currency', 'currency must be a three-letter ISO code');
    }

    const now = input.now ?? new Date();
    if (!isValidDate(now)) {
      throw invalid('updatedAt', 'Deal timestamp is invalid');
    }

    return new Deal({
      id: input.id,
      tenantId: input.tenantId,
      leadId: input.leadId,
      quotationId: input.quotationId ?? null,
      valueCents: input.valueCents,
      currency,
      status: 'open',
      expectedCloseDate:
        input.expectedCloseDate === null || input.expectedCloseDate === undefined
          ? null
          : copyDate(input.expectedCloseDate),
      lossReason: null,
      createdBy: input.createdBy.trim().slice(0, 255),
      wonAt: null,
      lostAt: null,
      createdAt: copyDate(now),
      updatedAt: copyDate(now),
    });
  }

  static reconstitute(snapshot: DealSnapshot): Deal {
    if (!isUuid(snapshot.id) || !isUuid(snapshot.tenantId) || !isUuid(snapshot.leadId)) {
      throw corrupt('identifiers');
    }
    if (!isDealStatus(snapshot.status)) {
      throw corrupt('status');
    }
    if (!isValidDate(snapshot.createdAt) || !isValidDate(snapshot.updatedAt)) {
      throw corrupt('timestamp');
    }

    return new Deal({
      ...snapshot,
      expectedCloseDate:
        snapshot.expectedCloseDate === null ? null : copyDate(snapshot.expectedCloseDate),
      wonAt: snapshot.wonAt === null ? null : copyDate(snapshot.wonAt),
      lostAt: snapshot.lostAt === null ? null : copyDate(snapshot.lostAt),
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
  get leadId(): string {
    return this.snapshot.leadId;
  }
  get quotationId(): string | null {
    return this.snapshot.quotationId;
  }
  get valueCents(): number {
    return this.snapshot.valueCents;
  }
  get currency(): string {
    return this.snapshot.currency;
  }
  get status(): DealStatus {
    return this.snapshot.status;
  }
  get expectedCloseDate(): Date | null {
    return this.snapshot.expectedCloseDate === null
      ? null
      : copyDate(this.snapshot.expectedCloseDate);
  }
  get lossReason(): string | null {
    return this.snapshot.lossReason;
  }
  get createdBy(): string {
    return this.snapshot.createdBy;
  }
  get wonAt(): Date | null {
    return this.snapshot.wonAt === null ? null : copyDate(this.snapshot.wonAt);
  }
  get lostAt(): Date | null {
    return this.snapshot.lostAt === null ? null : copyDate(this.snapshot.lostAt);
  }
  get createdAt(): Date {
    return copyDate(this.snapshot.createdAt);
  }
  get updatedAt(): Date {
    return copyDate(this.snapshot.updatedAt);
  }

  isOpen(): boolean {
    return this.snapshot.status === 'open';
  }

  win(now: Date = new Date()): Deal {
    if (this.snapshot.status === 'won') {
      return this;
    }
    if (this.snapshot.status === 'lost') {
      throw closed();
    }
    return new Deal({
      ...this.snapshot,
      status: 'won',
      wonAt: copyDate(now),
      updatedAt: copyDate(now),
    });
  }

  lose(reason: string | null | undefined, now: Date = new Date()): Deal {
    if (this.snapshot.status === 'lost') {
      return this;
    }
    if (this.snapshot.status === 'won') {
      throw closed();
    }
    const normalized = reason === null || reason === undefined ? null : reason.trim().slice(0, 500);
    return new Deal({
      ...this.snapshot,
      status: 'lost',
      lossReason: normalized !== null && normalized.length > 0 ? normalized : null,
      lostAt: copyDate(now),
      updatedAt: copyDate(now),
    });
  }

  toSnapshot(): DealSnapshot {
    return {
      ...this.snapshot,
      expectedCloseDate: this.expectedCloseDate,
      wonAt: this.wonAt,
      lostAt: this.lostAt,
      createdAt: copyDate(this.snapshot.createdAt),
      updatedAt: copyDate(this.snapshot.updatedAt),
    };
  }
}
