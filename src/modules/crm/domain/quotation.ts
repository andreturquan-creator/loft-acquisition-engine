import { AppError } from '../../../shared/index.js';
import { isUuid } from './identifiers.js';

export const QUOTATION_STATUSES = ['draft', 'sent', 'accepted', 'declined', 'expired'] as const;

export type QuotationStatus = (typeof QUOTATION_STATUSES)[number];

export const QUOTATION_STATUS_LABELS: Readonly<Record<QuotationStatus, string>> = {
  draft: 'Draft',
  sent: 'Sent',
  accepted: 'Accepted',
  declined: 'Declined',
  expired: 'Expired',
};

const MAX_AMOUNT_CENTS = 100_000_000;
const REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,59}$/;

export interface QuotationSnapshot {
  readonly id: string;
  readonly tenantId: string;
  readonly leadId: string;
  readonly reference: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly status: QuotationStatus;
  readonly validUntil: Date | null;
  readonly notes: string | null;
  readonly createdBy: string;
  readonly sentAt: Date | null;
  readonly acceptedAt: Date | null;
  readonly declinedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CreateQuotationInput {
  readonly id: string;
  readonly tenantId: string;
  readonly leadId: string;
  readonly reference: string;
  readonly amountCents: number;
  readonly currency?: string;
  readonly validUntil?: Date | null;
  readonly notes?: string | null;
  readonly createdBy: string;
  readonly now?: Date;
}

export function isQuotationStatus(value: unknown): value is QuotationStatus {
  return typeof value === 'string' && (QUOTATION_STATUSES as readonly string[]).includes(value);
}

function invalid(field: string, message: string): AppError {
  return new AppError(message, {
    statusCode: 400,
    code: 'INVALID_QUOTATION',
    details: { field },
  });
}

function corrupt(field: string): AppError {
  return new AppError(`Stored quotation has an invalid ${field}`, {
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

function optionalText(value: string | null | undefined, field: string, max: number): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) {
    return null;
  }
  if (normalized.length > max) {
    throw invalid(field, `${field} must be at most ${max} characters`);
  }
  return normalized;
}

function invalidTransition(from: QuotationStatus, to: QuotationStatus): AppError {
  return new AppError(`A quotation cannot move from ${from} to ${to}`, {
    statusCode: 409,
    code: 'INVALID_QUOTATION_TRANSITION',
    details: { from, to },
  });
}

/**
 * A priced proposal for one lead.
 *
 * Amounts are integer pence so totals never drift through floating point. Once
 * accepted, declined or expired the quotation is a historical fact; a revised
 * price is a new quotation.
 */
export class Quotation {
  private constructor(private readonly snapshot: QuotationSnapshot) {}

  static create(input: CreateQuotationInput): Quotation {
    if (!isUuid(input.id) || !isUuid(input.tenantId) || !isUuid(input.leadId)) {
      throw invalid('id', 'Quotation, tenant and lead ids must be UUIDs');
    }

    const reference = input.reference.trim();
    if (!REFERENCE_PATTERN.test(reference)) {
      throw invalid('reference', 'reference must be 1-60 letters, digits, dot, dash or slash');
    }

    if (
      !Number.isSafeInteger(input.amountCents) ||
      input.amountCents < 0 ||
      input.amountCents > MAX_AMOUNT_CENTS
    ) {
      throw invalid('amountCents', `amountCents must be between 0 and ${MAX_AMOUNT_CENTS}`);
    }

    const currency = (input.currency ?? 'GBP').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw invalid('currency', 'currency must be a three-letter ISO code');
    }

    if (
      input.validUntil !== null &&
      input.validUntil !== undefined &&
      !isValidDate(input.validUntil)
    ) {
      throw invalid('validUntil', 'validUntil must be a valid date');
    }

    const now = input.now ?? new Date();
    if (!isValidDate(now)) {
      throw invalid('updatedAt', 'Quotation timestamp is invalid');
    }

    return new Quotation({
      id: input.id,
      tenantId: input.tenantId,
      leadId: input.leadId,
      reference,
      amountCents: input.amountCents,
      currency,
      status: 'draft',
      validUntil:
        input.validUntil === null || input.validUntil === undefined
          ? null
          : copyDate(input.validUntil),
      notes: optionalText(input.notes, 'notes', 2_000),
      createdBy: input.createdBy.trim().slice(0, 255),
      sentAt: null,
      acceptedAt: null,
      declinedAt: null,
      createdAt: copyDate(now),
      updatedAt: copyDate(now),
    });
  }

  static reconstitute(snapshot: QuotationSnapshot): Quotation {
    if (!isUuid(snapshot.id) || !isUuid(snapshot.tenantId) || !isUuid(snapshot.leadId)) {
      throw corrupt('identifiers');
    }
    if (!isQuotationStatus(snapshot.status)) {
      throw corrupt('status');
    }
    if (!isValidDate(snapshot.createdAt) || !isValidDate(snapshot.updatedAt)) {
      throw corrupt('timestamp');
    }

    return new Quotation({
      ...snapshot,
      validUntil: snapshot.validUntil === null ? null : copyDate(snapshot.validUntil),
      sentAt: snapshot.sentAt === null ? null : copyDate(snapshot.sentAt),
      acceptedAt: snapshot.acceptedAt === null ? null : copyDate(snapshot.acceptedAt),
      declinedAt: snapshot.declinedAt === null ? null : copyDate(snapshot.declinedAt),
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
  get reference(): string {
    return this.snapshot.reference;
  }
  get amountCents(): number {
    return this.snapshot.amountCents;
  }
  get currency(): string {
    return this.snapshot.currency;
  }
  get status(): QuotationStatus {
    return this.snapshot.status;
  }
  get validUntil(): Date | null {
    return this.snapshot.validUntil === null ? null : copyDate(this.snapshot.validUntil);
  }
  get notes(): string | null {
    return this.snapshot.notes;
  }
  get createdBy(): string {
    return this.snapshot.createdBy;
  }
  get sentAt(): Date | null {
    return this.snapshot.sentAt === null ? null : copyDate(this.snapshot.sentAt);
  }
  get acceptedAt(): Date | null {
    return this.snapshot.acceptedAt === null ? null : copyDate(this.snapshot.acceptedAt);
  }
  get declinedAt(): Date | null {
    return this.snapshot.declinedAt === null ? null : copyDate(this.snapshot.declinedAt);
  }
  get createdAt(): Date {
    return copyDate(this.snapshot.createdAt);
  }
  get updatedAt(): Date {
    return copyDate(this.snapshot.updatedAt);
  }

  isOpen(): boolean {
    return this.snapshot.status === 'draft' || this.snapshot.status === 'sent';
  }

  send(now: Date = new Date()): Quotation {
    if (this.snapshot.status !== 'draft') {
      throw invalidTransition(this.snapshot.status, 'sent');
    }
    return new Quotation({
      ...this.snapshot,
      status: 'sent',
      sentAt: copyDate(now),
      updatedAt: copyDate(now),
    });
  }

  accept(now: Date = new Date()): Quotation {
    if (this.snapshot.status === 'accepted') {
      return this;
    }
    if (this.snapshot.status !== 'sent') {
      throw invalidTransition(this.snapshot.status, 'accepted');
    }
    return new Quotation({
      ...this.snapshot,
      status: 'accepted',
      acceptedAt: copyDate(now),
      updatedAt: copyDate(now),
    });
  }

  decline(now: Date = new Date()): Quotation {
    if (this.snapshot.status === 'declined') {
      return this;
    }
    if (this.snapshot.status !== 'sent') {
      throw invalidTransition(this.snapshot.status, 'declined');
    }
    return new Quotation({
      ...this.snapshot,
      status: 'declined',
      declinedAt: copyDate(now),
      updatedAt: copyDate(now),
    });
  }

  expire(now: Date = new Date()): Quotation {
    if (this.snapshot.status !== 'sent') {
      throw invalidTransition(this.snapshot.status, 'expired');
    }
    return new Quotation({
      ...this.snapshot,
      status: 'expired',
      updatedAt: copyDate(now),
    });
  }

  toSnapshot(): QuotationSnapshot {
    return {
      ...this.snapshot,
      validUntil: this.validUntil,
      sentAt: this.sentAt,
      acceptedAt: this.acceptedAt,
      declinedAt: this.declinedAt,
      createdAt: copyDate(this.snapshot.createdAt),
      updatedAt: copyDate(this.snapshot.updatedAt),
    };
  }
}
