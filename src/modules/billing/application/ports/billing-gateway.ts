import type { BillingPlanCode } from '../../domain/billing-plan.js';
import type { InvoiceStatus } from '../../domain/invoice.js';
import type { SubscriptionStatus } from '../../domain/subscription.js';

export interface GatewayCustomer {
  readonly stripeCustomerId: string;
}

export interface CheckoutSessionInput {
  readonly tenantId: string;
  readonly planCode: BillingPlanCode;
  readonly customerId: string;
  readonly productName: string;
  readonly unitAmountCents: number;
  readonly currency: string;
  readonly successUrl: string;
  readonly cancelUrl: string;
}

export interface CheckoutSessionResult {
  readonly id: string;
  readonly url: string;
}

/**
 * Stripe-shaped subscription data translated into billing language. Optional
 * metadata is only present when Stripe supplied it.
 */
export interface GatewaySubscription {
  readonly stripeSubscriptionId: string;
  readonly stripeCustomerId: string;
  readonly tenantId?: string;
  readonly planCode?: BillingPlanCode;
  readonly status: SubscriptionStatus;
  readonly currentPeriodStart: Date | null;
  readonly currentPeriodEnd: Date | null;
  readonly cancelAtPeriodEnd: boolean;
}

export interface GatewayInvoice {
  readonly stripeInvoiceId: string;
  readonly stripeCustomerId: string;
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
}

export type BillingWebhookEvent =
  | {
      readonly kind: 'subscription';
      readonly id: string;
      readonly type: string;
      readonly subscription: GatewaySubscription;
    }
  | {
      readonly kind: 'invoice';
      readonly id: string;
      readonly type: string;
      readonly invoice: GatewayInvoice;
    }
  | {
      readonly kind: 'ignored';
      readonly id: string;
      readonly type: string;
    };

/**
 * Port for the payment provider. The application never depends on the Stripe
 * SDK; the adapter verifies signatures and normalizes payloads.
 */
export interface BillingGateway {
  ensureCustomer(tenantId: string): Promise<GatewayCustomer>;
  createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult>;
  parseWebhook(payload: Buffer, signature: string): Promise<BillingWebhookEvent>;
}
