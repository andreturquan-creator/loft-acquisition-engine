import { AppError } from '../../../shared/index.js';
import { isUuid } from './identifiers.js';

export const INVOICE_STATUSES = ['draft', 'open', 'paid', 'uncollectible', 'void'] as const;

export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export interface InvoiceSnapshot {
  readonly id: string;
  readonly tenantId: string;
  readonly stripeInvoiceId: string;
  readonly stripeSubscriptionId: string | null;
  readonly number: string | null;
  readonly status: InvoiceStatus;
  readonly currency: string;
  readonly amountDueCents: number;
  readonly amountPaidCents: number;
  readonly periodStart: Date | null;
  readonly periodEnd: Date | null;
  readonly hostedInvoiceUrl: string | null;
  readonly invoicePdfUrl: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

function invoiceDataCorruption(field: string): AppError {
  return new AppError(`Stored invoice has an invalid ${field}`, {
    statusCode: 500,
    code: 'BILLING_DATA_CORRUPT',
    details: { field },
  });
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

export function isInvoiceStatus(value: unknown): value is InvoiceStatus {
  return typeof value === 'string' && (INVOICE_STATUSES as readonly string[]).includes(value);
}

/**
 * Invoice projection used for billing history and dunning. Stripe owns the
 * authoritative invoice lifecycle; these transitions mirror webhook facts.
 */
export class Invoice {
  private constructor(private readonly snapshot: InvoiceSnapshot) {}

  static reconstitute(snapshot: InvoiceSnapshot): Invoice {
    if (!isUuid(snapshot.id)) {
      throw invoiceDataCorruption('id');
    }
    if (!isUuid(snapshot.tenantId)) {
      throw invoiceDataCorruption('tenant_id');
    }
    if (snapshot.stripeInvoiceId.trim().length === 0) {
      throw invoiceDataCorruption('stripe_invoice_id');
    }
    if (
      snapshot.stripeSubscriptionId !== null &&
      snapshot.stripeSubscriptionId.trim().length === 0
    ) {
      throw invoiceDataCorruption('stripe_subscription_id');
    }
    if (!isInvoiceStatus(snapshot.status)) {
      throw invoiceDataCorruption('status');
    }
    if (!/^[a-z]{3}$/.test(snapshot.currency)) {
      throw invoiceDataCorruption('currency');
    }
    if (
      !isNonNegativeInteger(snapshot.amountDueCents) ||
      !isNonNegativeInteger(snapshot.amountPaidCents)
    ) {
      throw invoiceDataCorruption('amount');
    }
    if (!isValidDate(snapshot.createdAt) || !isValidDate(snapshot.updatedAt)) {
      throw invoiceDataCorruption('timestamp');
    }
    if (snapshot.updatedAt.getTime() < snapshot.createdAt.getTime()) {
      throw invoiceDataCorruption('updated_at');
    }
    if (snapshot.periodStart !== null && !isValidDate(snapshot.periodStart)) {
      throw invoiceDataCorruption('period_start');
    }
    if (snapshot.periodEnd !== null && !isValidDate(snapshot.periodEnd)) {
      throw invoiceDataCorruption('period_end');
    }
    if (
      snapshot.periodStart !== null &&
      snapshot.periodEnd !== null &&
      snapshot.periodEnd.getTime() < snapshot.periodStart.getTime()
    ) {
      throw invoiceDataCorruption('period');
    }

    return new Invoice({
      ...snapshot,
      periodStart: snapshot.periodStart === null ? null : copyDate(snapshot.periodStart),
      periodEnd: snapshot.periodEnd === null ? null : copyDate(snapshot.periodEnd),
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

  get stripeInvoiceId(): string {
    return this.snapshot.stripeInvoiceId;
  }

  get stripeSubscriptionId(): string | null {
    return this.snapshot.stripeSubscriptionId;
  }

  get number(): string | null {
    return this.snapshot.number;
  }

  get status(): InvoiceStatus {
    return this.snapshot.status;
  }

  get currency(): string {
    return this.snapshot.currency;
  }

  get amountDueCents(): number {
    return this.snapshot.amountDueCents;
  }

  get amountPaidCents(): number {
    return this.snapshot.amountPaidCents;
  }

  get periodStart(): Date | null {
    return this.snapshot.periodStart === null ? null : copyDate(this.snapshot.periodStart);
  }

  get periodEnd(): Date | null {
    return this.snapshot.periodEnd === null ? null : copyDate(this.snapshot.periodEnd);
  }

  get hostedInvoiceUrl(): string | null {
    return this.snapshot.hostedInvoiceUrl;
  }

  get invoicePdfUrl(): string | null {
    return this.snapshot.invoicePdfUrl;
  }

  get createdAt(): Date {
    return copyDate(this.snapshot.createdAt);
  }

  get updatedAt(): Date {
    return copyDate(this.snapshot.updatedAt);
  }

  isPaid(): boolean {
    return this.snapshot.status === 'paid';
  }

  isOpen(): boolean {
    return this.snapshot.status === 'open';
  }
}
