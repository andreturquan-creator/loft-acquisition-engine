import Stripe from 'stripe';
import { AppError } from '../../../shared/index.js';
import type {
  BillingGateway,
  BillingWebhookEvent,
  CheckoutSessionInput,
  CheckoutSessionResult,
  GatewayCustomer,
  GatewayInvoice,
  GatewaySubscription,
} from '../application/ports/billing-gateway.js';
import { isBillingPlanCode } from '../domain/billing-plan.js';
import type { InvoiceStatus } from '../domain/invoice.js';
import type { SubscriptionStatus } from '../domain/subscription.js';

export interface StripeBillingGatewayOptions {
  readonly secretKey?: string;
  readonly webhookSecret?: string;
}

function providerError(action: string, cause: unknown): AppError {
  return new AppError(`Stripe ${action} failed`, {
    statusCode: 502,
    code: 'PAYMENT_PROVIDER_ERROR',
    cause,
  });
}

function invalidPayload(kind: string): AppError {
  return new AppError(`Stripe ${kind} payload is invalid`, {
    statusCode: 502,
    code: 'PAYMENT_PROVIDER_PAYLOAD_INVALID',
  });
}

function metadataValue(metadata: Stripe.Metadata, key: string): string | undefined {
  const value = metadata[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function stripeReferenceId(value: string | { readonly id: string } | null): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value !== null) {
    return value.id;
  }
  throw invalidPayload('reference');
}

function toDate(seconds: number): Date {
  return new Date(seconds * 1_000);
}

function mapSubscriptionStatus(status: Stripe.Subscription.Status): SubscriptionStatus {
  switch (status) {
    case 'trialing':
      return 'trialing';
    case 'active':
      return 'active';
    case 'past_due':
      return 'past_due';
    case 'canceled':
      return 'canceled';
    case 'incomplete':
      return 'incomplete';
    case 'unpaid':
      return 'unpaid';
    case 'incomplete_expired':
      // Stripe treats this as terminal; mirror the closest domain state.
      return 'canceled';
    case 'paused':
      // Paused subscriptions collect nothing, so they must not be entitled.
      return 'incomplete';
    default:
      throw invalidPayload('subscription status');
  }
}

function mapInvoiceStatus(status: Stripe.Invoice.Status | null): InvoiceStatus {
  switch (status) {
    case 'draft':
      return 'draft';
    case 'open':
      return 'open';
    case 'paid':
      return 'paid';
    case 'uncollectible':
      return 'uncollectible';
    case 'void':
      return 'void';
    case null:
      return 'draft';
    default:
      throw invalidPayload('invoice status');
  }
}

function asSubscription(object: unknown): Stripe.Subscription {
  if (
    typeof object === 'object' &&
    object !== null &&
    (object as { readonly object?: unknown }).object === 'subscription'
  ) {
    return object as Stripe.Subscription;
  }
  throw invalidPayload('subscription');
}

function asInvoice(object: unknown): Stripe.Invoice {
  if (
    typeof object === 'object' &&
    object !== null &&
    (object as { readonly object?: unknown }).object === 'invoice'
  ) {
    return object as Stripe.Invoice;
  }
  throw invalidPayload('invoice');
}

function toGatewaySubscription(subscription: Stripe.Subscription): GatewaySubscription {
  const item = subscription.items.data[0];
  const tenantId = metadataValue(subscription.metadata, 'tenant_id');
  const planCode =
    metadataValue(subscription.metadata, 'plan_code') ??
    (item === undefined ? undefined : metadataValue(item.price.metadata, 'plan_code'));

  return {
    stripeSubscriptionId: subscription.id,
    stripeCustomerId: stripeReferenceId(subscription.customer),
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(planCode !== undefined && isBillingPlanCode(planCode) ? { planCode } : {}),
    status: mapSubscriptionStatus(subscription.status),
    currentPeriodStart: item === undefined ? null : toDate(item.current_period_start),
    currentPeriodEnd: item === undefined ? null : toDate(item.current_period_end),
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
  };
}

function toGatewayInvoice(invoice: Stripe.Invoice): GatewayInvoice {
  const parentSubscription = invoice.parent?.subscription_details?.subscription ?? null;

  return {
    stripeInvoiceId: invoice.id,
    stripeCustomerId: stripeReferenceId(invoice.customer),
    stripeSubscriptionId:
      parentSubscription === null ? null : stripeReferenceId(parentSubscription),
    number: invoice.number,
    status: mapInvoiceStatus(invoice.status),
    currency: invoice.currency.toLowerCase(),
    amountDueCents: invoice.amount_due,
    amountPaidCents: invoice.amount_paid,
    periodStart: toDate(invoice.period_start),
    periodEnd: toDate(invoice.period_end),
    hostedInvoiceUrl: invoice.hosted_invoice_url ?? null,
    invoicePdfUrl: invoice.invoice_pdf ?? null,
  };
}

/**
 * Stripe adapter. It owns the SDK, signature verification and payload
 * normalization; the application layer only sees billing language.
 */
export class StripeBillingGateway implements BillingGateway {
  private readonly client: Stripe | undefined;

  constructor(private readonly options: StripeBillingGatewayOptions) {
    this.client =
      options.secretKey === undefined
        ? undefined
        : new Stripe(options.secretKey, {
            maxNetworkRetries: 2,
            timeout: 15_000,
          });
  }

  async ensureCustomer(tenantId: string): Promise<GatewayCustomer> {
    const client = this.requireClient();

    try {
      const customer = await client.customers.create({
        metadata: { tenant_id: tenantId },
      });
      return { stripeCustomerId: customer.id };
    } catch (error) {
      throw providerError('customer creation', error);
    }
  }

  async createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult> {
    const client = this.requireClient();
    const metadata = {
      tenant_id: input.tenantId,
      plan_code: input.planCode,
    };

    try {
      const session = await client.checkout.sessions.create({
        mode: 'subscription',
        customer: input.customerId,
        client_reference_id: input.tenantId,
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: input.currency,
              unit_amount: input.unitAmountCents,
              recurring: { interval: 'month' },
              product_data: { name: input.productName },
            },
          },
        ],
        subscription_data: { metadata },
        metadata,
        allow_promotion_codes: true,
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
      });

      if (session.url === null) {
        throw invalidPayload('checkout session');
      }

      return { id: session.id, url: session.url };
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw providerError('checkout session creation', error);
    }
  }

  parseWebhook(payload: Buffer, signature: string): Promise<BillingWebhookEvent> {
    const client = this.requireClient();
    const webhookSecret = this.options.webhookSecret;
    if (webhookSecret === undefined) {
      throw new AppError('Stripe webhook verification is not configured', {
        statusCode: 503,
        code: 'BILLING_WEBHOOK_NOT_CONFIGURED',
      });
    }

    let event: Stripe.Event;
    try {
      event = client.webhooks.constructEvent(payload, signature, webhookSecret);
    } catch (error) {
      throw new AppError('Invalid Stripe webhook signature', {
        statusCode: 400,
        code: 'INVALID_WEBHOOK_SIGNATURE',
        cause: error,
      });
    }

    let normalized: BillingWebhookEvent;
    switch (event.type) {
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
        normalized = {
          kind: 'subscription',
          id: event.id,
          type: event.type,
          subscription: toGatewaySubscription(asSubscription(event.data.object)),
        };
        break;
      case 'invoice.paid':
      case 'invoice.payment_failed':
      case 'invoice.finalized':
      case 'invoice.marked_uncollectible':
      case 'invoice.voided':
        normalized = {
          kind: 'invoice',
          id: event.id,
          type: event.type,
          invoice: toGatewayInvoice(asInvoice(event.data.object)),
        };
        break;
      default:
        normalized = { kind: 'ignored', id: event.id, type: event.type };
        break;
    }

    return Promise.resolve(normalized);
  }

  private requireClient(): Stripe {
    if (this.client === undefined) {
      throw new AppError('Billing provider is not configured', {
        statusCode: 503,
        code: 'BILLING_NOT_CONFIGURED',
      });
    }
    return this.client;
  }
}
