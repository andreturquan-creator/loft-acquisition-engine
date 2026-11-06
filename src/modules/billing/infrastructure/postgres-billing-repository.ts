import { AppError } from '../../../shared/index.js';
import type { Database } from '../../../shared/ports/database.js';
import type {
  BillingCustomer,
  BillingRepository,
  WebhookClaimResult,
  WebhookEventClaim,
} from '../application/ports/billing-repository.js';
import { isBillingPlanCode } from '../domain/billing-plan.js';
import { Invoice, isInvoiceStatus, type InvoiceStatus } from '../domain/invoice.js';
import {
  isSubscriptionStatus,
  Subscription,
  type SubscriptionStatus,
} from '../domain/subscription.js';

const CUSTOMER_COLUMNS = 'tenant_id, stripe_customer_id, created_at, updated_at';

const SUBSCRIPTION_COLUMNS = `id, tenant_id, stripe_subscription_id, plan_code, status,
  current_period_start, current_period_end, cancel_at_period_end, created_at, updated_at`;

const INVOICE_COLUMNS = `id, tenant_id, stripe_invoice_id, stripe_subscription_id, number, status,
  currency, amount_due, amount_paid, period_start, period_end,
  hosted_invoice_url, invoice_pdf_url, created_at, updated_at`;

interface CustomerRow extends Record<string, unknown> {
  readonly tenant_id: string;
  readonly stripe_customer_id: string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface SubscriptionRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly stripe_subscription_id: string;
  readonly plan_code: string;
  readonly status: string;
  readonly current_period_start: Date | string | null;
  readonly current_period_end: Date | string | null;
  readonly cancel_at_period_end: boolean;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface InvoiceRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly stripe_invoice_id: string;
  readonly stripe_subscription_id: string | null;
  readonly number: string | null;
  readonly status: string;
  readonly currency: string;
  readonly amount_due: number;
  readonly amount_paid: number;
  readonly period_start: Date | string | null;
  readonly period_end: Date | string | null;
  readonly hosted_invoice_url: string | null;
  readonly invoice_pdf_url: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface WebhookRow extends Record<string, unknown> {
  readonly stripe_event_id: string;
}

function dataCorruption(field: string): AppError {
  return new AppError(`Stored billing record has an invalid ${field}`, {
    statusCode: 500,
    code: 'BILLING_DATA_CORRUPT',
    details: { field },
  });
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === '23505'
  );
}

function toDate(value: Date | string, field: string): Date {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw dataCorruption(field);
  }
  return date;
}

function toNullableDate(value: Date | string | null, field: string): Date | null {
  return value === null ? null : toDate(value, field);
}

function toSubscriptionStatus(value: string): SubscriptionStatus {
  if (!isSubscriptionStatus(value)) {
    throw dataCorruption('status');
  }
  return value;
}

function toInvoiceStatus(value: string): InvoiceStatus {
  if (!isInvoiceStatus(value)) {
    throw dataCorruption('status');
  }
  return value;
}

function requireRow<Row>(rows: readonly Row[], field: string): Row {
  const row = rows[0];
  if (row === undefined) {
    throw dataCorruption(field);
  }
  return row;
}

function mapCustomer(row: CustomerRow): BillingCustomer {
  return {
    tenantId: row.tenant_id,
    stripeCustomerId: row.stripe_customer_id,
    createdAt: toDate(row.created_at, 'created_at'),
    updatedAt: toDate(row.updated_at, 'updated_at'),
  };
}

function mapSubscription(row: SubscriptionRow): Subscription {
  if (!isBillingPlanCode(row.plan_code)) {
    throw dataCorruption('plan_code');
  }

  return Subscription.reconstitute({
    id: row.id,
    tenantId: row.tenant_id,
    stripeSubscriptionId: row.stripe_subscription_id,
    planCode: row.plan_code,
    status: toSubscriptionStatus(row.status),
    currentPeriodStart: toNullableDate(row.current_period_start, 'current_period_start'),
    currentPeriodEnd: toNullableDate(row.current_period_end, 'current_period_end'),
    cancelAtPeriodEnd: row.cancel_at_period_end,
    createdAt: toDate(row.created_at, 'created_at'),
    updatedAt: toDate(row.updated_at, 'updated_at'),
  });
}

function mapInvoice(row: InvoiceRow): Invoice {
  return Invoice.reconstitute({
    id: row.id,
    tenantId: row.tenant_id,
    stripeInvoiceId: row.stripe_invoice_id,
    stripeSubscriptionId: row.stripe_subscription_id,
    number: row.number,
    status: toInvoiceStatus(row.status),
    currency: row.currency,
    amountDueCents: row.amount_due,
    amountPaidCents: row.amount_paid,
    periodStart: toNullableDate(row.period_start, 'period_start'),
    periodEnd: toNullableDate(row.period_end, 'period_end'),
    hostedInvoiceUrl: row.hosted_invoice_url,
    invoicePdfUrl: row.invoice_pdf_url,
    createdAt: toDate(row.created_at, 'created_at'),
    updatedAt: toDate(row.updated_at, 'updated_at'),
  });
}

/**
 * Billing-owned PostgreSQL adapter. Every statement is parameterized and only
 * touches `billing.*`; tenant IDs remain logical references.
 */
export class PostgresBillingRepository implements BillingRepository {
  constructor(private readonly database: Database) {}

  async findCustomerByTenantId(tenantId: string): Promise<BillingCustomer | undefined> {
    const result = await this.database.query<CustomerRow>(
      `SELECT ${CUSTOMER_COLUMNS} FROM billing.customers WHERE tenant_id = $1 LIMIT 1`,
      [tenantId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapCustomer(row);
  }

  async findCustomerByStripeId(stripeCustomerId: string): Promise<BillingCustomer | undefined> {
    const result = await this.database.query<CustomerRow>(
      `SELECT ${CUSTOMER_COLUMNS} FROM billing.customers WHERE stripe_customer_id = $1 LIMIT 1`,
      [stripeCustomerId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapCustomer(row);
  }

  async saveCustomer(customer: BillingCustomer): Promise<BillingCustomer> {
    try {
      const result = await this.database.query<CustomerRow>(
        `INSERT INTO billing.customers (tenant_id, stripe_customer_id)
         VALUES ($1, $2)
         ON CONFLICT (tenant_id) DO UPDATE
           SET stripe_customer_id = EXCLUDED.stripe_customer_id
         RETURNING ${CUSTOMER_COLUMNS}`,
        [customer.tenantId, customer.stripeCustomerId],
      );

      return mapCustomer(requireRow(result.rows, 'customer'));
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw AppError.conflict(
          'Stripe customer is already linked to another tenant',
          'STRIPE_CUSTOMER_CONFLICT',
        );
      }
      throw error;
    }
  }

  async findSubscriptionByTenantId(tenantId: string): Promise<Subscription | undefined> {
    const result = await this.database.query<SubscriptionRow>(
      `SELECT ${SUBSCRIPTION_COLUMNS}
       FROM billing.subscriptions
       WHERE tenant_id = $1
       ORDER BY created_at DESC, updated_at DESC
       LIMIT 1`,
      [tenantId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapSubscription(row);
  }

  async findSubscriptionByStripeId(
    stripeSubscriptionId: string,
  ): Promise<Subscription | undefined> {
    const result = await this.database.query<SubscriptionRow>(
      `SELECT ${SUBSCRIPTION_COLUMNS}
       FROM billing.subscriptions
       WHERE stripe_subscription_id = $1
       LIMIT 1`,
      [stripeSubscriptionId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapSubscription(row);
  }

  async saveSubscription(subscription: Subscription): Promise<Subscription> {
    const result = await this.database.query<SubscriptionRow>(
      `INSERT INTO billing.subscriptions (
         id, tenant_id, stripe_subscription_id, plan_code, status,
         current_period_start, current_period_end, cancel_at_period_end
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (stripe_subscription_id) DO UPDATE
         SET tenant_id = EXCLUDED.tenant_id,
             plan_code = EXCLUDED.plan_code,
             status = EXCLUDED.status,
             current_period_start = EXCLUDED.current_period_start,
             current_period_end = EXCLUDED.current_period_end,
             cancel_at_period_end = EXCLUDED.cancel_at_period_end
       RETURNING ${SUBSCRIPTION_COLUMNS}`,
      [
        subscription.id,
        subscription.tenantId,
        subscription.stripeSubscriptionId,
        subscription.planCode,
        subscription.status,
        subscription.currentPeriodStart,
        subscription.currentPeriodEnd,
        subscription.cancelAtPeriodEnd,
      ],
    );

    return mapSubscription(requireRow(result.rows, 'subscription'));
  }

  async findInvoicesByTenantId(tenantId: string, limit: number): Promise<readonly Invoice[]> {
    const result = await this.database.query<InvoiceRow>(
      `SELECT ${INVOICE_COLUMNS}
       FROM billing.invoices
       WHERE tenant_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [tenantId, limit],
    );

    return result.rows.map(mapInvoice);
  }

  async saveInvoice(invoice: Invoice): Promise<Invoice> {
    const result = await this.database.query<InvoiceRow>(
      `INSERT INTO billing.invoices (
         id, tenant_id, stripe_invoice_id, stripe_subscription_id, number, status,
         currency, amount_due, amount_paid, period_start, period_end,
         hosted_invoice_url, invoice_pdf_url
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (stripe_invoice_id) DO UPDATE
         SET tenant_id = EXCLUDED.tenant_id,
             stripe_subscription_id = EXCLUDED.stripe_subscription_id,
             number = EXCLUDED.number,
             status = EXCLUDED.status,
             currency = EXCLUDED.currency,
             amount_due = EXCLUDED.amount_due,
             amount_paid = EXCLUDED.amount_paid,
             period_start = EXCLUDED.period_start,
             period_end = EXCLUDED.period_end,
             hosted_invoice_url = EXCLUDED.hosted_invoice_url,
             invoice_pdf_url = EXCLUDED.invoice_pdf_url
       RETURNING ${INVOICE_COLUMNS}`,
      [
        invoice.id,
        invoice.tenantId,
        invoice.stripeInvoiceId,
        invoice.stripeSubscriptionId,
        invoice.number,
        invoice.status,
        invoice.currency,
        invoice.amountDueCents,
        invoice.amountPaidCents,
        invoice.periodStart,
        invoice.periodEnd,
        invoice.hostedInvoiceUrl,
        invoice.invoicePdfUrl,
      ],
    );

    return mapInvoice(requireRow(result.rows, 'invoice'));
  }

  async claimWebhookEvent(event: WebhookEventClaim): Promise<WebhookClaimResult> {
    const serialized = JSON.stringify(event.payload) ?? 'null';
    const result = await this.database.query<WebhookRow>(
      `INSERT INTO billing.webhook_events AS webhook_event
         (stripe_event_id, event_type, payload)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (stripe_event_id) DO UPDATE
         SET status = 'received',
             error_message = NULL,
             processed_at = NULL
         WHERE webhook_event.status = 'failed'
       RETURNING stripe_event_id`,
      [event.stripeEventId, event.eventType, serialized],
    );

    return result.rows[0] === undefined ? 'duplicate' : 'process';
  }

  async markWebhookEventProcessed(stripeEventId: string): Promise<void> {
    await this.database.query(
      `UPDATE billing.webhook_events
       SET status = 'processed', error_message = NULL, processed_at = now()
       WHERE stripe_event_id = $1`,
      [stripeEventId],
    );
  }

  async markWebhookEventIgnored(stripeEventId: string): Promise<void> {
    await this.database.query(
      `UPDATE billing.webhook_events
       SET status = 'ignored', error_message = NULL, processed_at = now()
       WHERE stripe_event_id = $1`,
      [stripeEventId],
    );
  }

  async markWebhookEventFailed(stripeEventId: string, errorMessage: string): Promise<void> {
    await this.database.query(
      `UPDATE billing.webhook_events
       SET status = 'failed', error_message = $2, processed_at = now()
       WHERE stripe_event_id = $1`,
      [stripeEventId, errorMessage.slice(0, 1_000)],
    );
  }
}
